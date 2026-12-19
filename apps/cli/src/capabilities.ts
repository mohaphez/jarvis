import type { ProviderDestination } from "@jarvis/configuration";
import { REVIEWED_COACH, voiceCapabilitiesFor, type LocalCapabilities } from "@jarvis/providers";
import type { DesktopLockReason } from "@jarvis/security";
import { ModuleStore, type InstalledModule } from "@jarvis/modules";

import type { DesktopJobs } from "./desktop-jobs.js";
import { REVIEWED_INSTALLED_ADAPTERS, type ReviewedInstalledAdapter } from "./adapters/registry.js";
import { PREVIOUS_TIMER, REVIEWED_TIMER } from "./timer/source.js";
import { VOICE_ACTIONS, type VoiceAction } from "./modules/verification.js";

/** Why one installed or configured capability cannot run now. Safe to show locally. */
export type CapabilityReason =
  | "available"
  | "not_installed"
  | "pin_mismatch"
  | "disabled"
  | "damaged"
  | "incompatible"
  | "capability_not_approved"
  | "integrity_unavailable"
  | "desktop_verification_required"
  | "desktop_locked"
  | "desktop_unavailable"
  | "provider_unavailable"
  | "no_production_route"
  | "configuration_unreadable";

export interface CapabilityInventoryEntry {
  readonly id: string;
  readonly label: string;
  readonly kind: "tool" | "skill" | "module";
  readonly lifetime: "independent-job" | "session-skill" | "unavailable";
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly pinned: boolean;
  readonly capabilityApproved: boolean;
  readonly integrity: "absent" | "active" | "disabled" | "damaged" | "incompatible";
  readonly verificationRequired: boolean;
  readonly desktopAllowed: boolean;
  readonly routeAvailable: boolean;
  readonly handsFree: boolean;
  readonly providerStatusShared: boolean;
  readonly installedValid: boolean;
  readonly available: boolean;
  readonly reason: CapabilityReason;
  readonly version: string | null;
  readonly sha256: string | null;
  readonly skills: readonly string[];
  readonly tools: readonly string[];
}

export interface CapabilityInventory {
  readonly entries: readonly CapabilityInventoryEntry[];
  /** Curated extra tools for generic provider guidance; never raw module text. */
  readonly providerTools: NonNullable<LocalCapabilities["tools"]>;
}

interface InventoryRequest {
  readonly storePath: string;
  readonly destination: ProviderDestination | null;
  readonly desktop: DesktopJobs | undefined;
  readonly handsFree: boolean;
  readonly providerStatusShared: boolean;
}

const ACTION_LABELS: Readonly<Record<VoiceAction, string>> = Object.freeze({
  timer: "Timer",
  coach: "English Coach",
  "text-stats": "Text Stats",
});

function adapterForAction(action: VoiceAction): ReviewedInstalledAdapter | undefined {
  return REVIEWED_INSTALLED_ADAPTERS.find((adapter) => adapter.action === action);
}

function desktopReason(desktop: DesktopJobs | undefined, action: VoiceAction): { allowed: boolean; reason: CapabilityReason | null; required: boolean } {
  const required = desktop?.requiresVerification(action) ?? true;
  if (desktop === undefined) {
    return { allowed: false, reason: required ? "desktop_unavailable" : "configuration_unreadable", required };
  }
  const allowed = desktop.allowsVoice(action);
  if (allowed) return { allowed: true, reason: null, required };
  const reason: DesktopLockReason = desktop.lockReason();
  if (reason === "locked") return { allowed: false, reason: "desktop_locked", required };
  if (required && reason === "verification_required") return { allowed: false, reason: "desktop_verification_required", required };
  return { allowed: false, reason: "desktop_unavailable", required };
}

/**
 * Re-evaluate one reviewed entry against the current desktop sample and authority. Installation,
 * explicit verification and revocation stay on the entry; lock/terminal/observer policy is live.
 */
export function liveDesktopCapability(
  entry: CapabilityInventoryEntry,
  desktop: DesktopJobs | undefined,
  action: VoiceAction,
): Pick<CapabilityInventoryEntry, "available" | "desktopAllowed" | "reason" | "verificationRequired"> {
  if (!entry.installedValid) {
    return { available: false, desktopAllowed: false, reason: entry.reason, verificationRequired: entry.verificationRequired };
  }
  const state = desktopReason(desktop, action);
  if (!entry.routeAvailable) {
    return { available: false, desktopAllowed: state.allowed, reason: "provider_unavailable", verificationRequired: state.required };
  }
  return {
    available: state.allowed,
    desktopAllowed: state.allowed,
    reason: state.allowed ? "available" : state.reason ?? "desktop_unavailable",
    verificationRequired: state.required,
  };
}

function activeSnapshot(store: ModuleStore, module: string): boolean {
  return store.snapshot().modules.some((entry) => entry.id === module && store.isCurrent(entry));
}

function reviewedAction(
  action: VoiceAction,
  store: ModuleStore | null,
  source: InstalledModule | undefined,
  request: InventoryRequest,
): CapabilityInventoryEntry {
  const spec = VOICE_ACTIONS[action];
  const adapter = adapterForAction(action);
  const label = adapter?.label ?? ACTION_LABELS[action];
  const pin = spec.pin;
  const routeAvailable = request.destination !== null && voiceCapabilitiesFor(request.destination) !== undefined;
  const desktop = desktopReason(request.desktop, action);
  const version = source?.version ?? null;
  const sha256 = source?.sha256 ?? null;
  const installed = source !== undefined;
  const pinned = installed && source.version === pin.version && source.sha256 === pin.sha256;
  const status = source === undefined ? "absent" : source.status === "active" ? (source.enabled ? "active" : "disabled") : source.status;
  const enabled = source?.enabled === true && status === "active";
  const capabilityId = action === "timer" ? REVIEWED_TIMER.id : adapter?.pin.capability;
  const capabilityApproved = capabilityId === undefined
    ? true
    : source?.capabilities.some((entry) => entry.capability.id === capabilityId && entry.capability.kind === "local" && entry.approved) === true;
  const expectedTools = action === "timer"
    ? { server: REVIEWED_TIMER.server, capability: REVIEWED_TIMER.capability, actions: REVIEWED_TIMER.actions }
    : adapter === undefined ? undefined : { server: adapter.pin.server, capability: adapter.pin.capability, actions: adapter.pin.actions };
  const integrityValid = status === "active" && store !== null && activeSnapshot(store, pin.id) &&
    (expectedTools === undefined || source?.manifest?.mcpServers.some((server) =>
      server.id === expectedTools.server &&
      server.tools.length === expectedTools.actions.length &&
      expectedTools.actions.every((name) => server.tools.some((tool) => tool.name === name && tool.capability === expectedTools.capability)) &&
      server.tools.every((tool) => expectedTools.actions.includes(tool.name) && tool.capability === expectedTools.capability)) === true);
  const installedValid = installed && pinned && enabled && capabilityApproved && integrityValid;
  let reason: CapabilityReason = "available";
  if (store === null) reason = "configuration_unreadable";
  else if (!installed) reason = "not_installed";
  else if (status === "damaged") reason = "damaged";
  else if (status === "incompatible") reason = "incompatible";
  else if (!pinned) reason = "pin_mismatch";
  else if (!enabled) reason = "disabled";
  else if (!capabilityApproved) reason = "capability_not_approved";
  else if (!integrityValid) reason = "integrity_unavailable";
  else if (!routeAvailable) reason = "provider_unavailable";
  else if (!desktop.allowed) reason = desktop.reason ?? "desktop_unavailable";
  return Object.freeze({
    id: pin.id,
    label,
    kind: action === "timer" || adapter !== undefined ? "tool" : "skill",
    lifetime: action === "timer" || adapter !== undefined ? "independent-job" : "session-skill",
    installed,
    enabled,
    pinned,
    capabilityApproved,
    integrity: status === "disabled" ? "disabled" : status,
    verificationRequired: desktop.required,
    desktopAllowed: desktop.allowed,
    routeAvailable,
    handsFree: request.handsFree,
    providerStatusShared: request.providerStatusShared && action === "timer",
    installedValid,
    available: reason === "available",
    reason,
    version,
    sha256,
    skills: source?.manifest?.skills.map((skill) => skill.id) ?? [],
    tools: source?.manifest?.mcpServers.flatMap((server) => server.tools.map((tool) => tool.name)) ?? [],
  });
}

function genericModules(store: ModuleStore | null, excluded: ReadonlySet<string>, request: InventoryRequest): CapabilityInventoryEntry[] {
  if (store === null) return [];
  const snapshotIds = new Set(store.snapshot().modules.filter((entry) => store.isCurrent(entry)).map((entry) => entry.id));
  const entries: CapabilityInventoryEntry[] = [];
  for (const record of store.list()) {
    if (excluded.has(record.id)) continue;
    const manifest = record.manifest;
    const active = record.status === "active" && record.enabled && snapshotIds.has(record.id);
    const approved = record.capabilities.filter((entry) => entry.approved).map((entry) => entry.capability.id);
    const reason: CapabilityReason = record.status === "damaged" ? "damaged"
      : record.status === "incompatible" ? "incompatible"
        : !record.enabled ? "disabled"
          : !active ? "integrity_unavailable"
            : "no_production_route";
    entries.push(Object.freeze({
      id: record.id,
      label: manifest?.name ?? record.id,
      kind: "module",
      lifetime: "unavailable",
      installed: true,
      enabled: record.enabled,
      pinned: false,
      capabilityApproved: approved.length > 0,
      integrity: record.status === "disabled" ? "disabled" : record.status,
      verificationRequired: false,
      desktopAllowed: false,
      routeAvailable: manifest !== null && request.destination !== null && voiceCapabilitiesFor(request.destination) !== undefined,
      handsFree: request.handsFree,
      providerStatusShared: false,
      installedValid: active,
      available: false,
      reason,
      version: record.version,
      sha256: record.sha256,
      skills: manifest?.skills.map((skill) => skill.id) ?? [],
      tools: manifest?.mcpServers.flatMap((server) => server.tools.map((tool) => tool.name)) ?? [],
    }));
  }
  return entries;
}

/**
 * One host capability view from the private module store, reviewed pins, action verification
 * policy and provider route. Installation, enablement, pin, capability approval, verification,
 * run mode and provider status sharing remain separate fields; routing and messaging read
 * this view rather than reconstructing availability independently.
 */
export async function buildCapabilityInventory(request: InventoryRequest): Promise<CapabilityInventory> {
  const opened = await ModuleStore.open(request.storePath);
  const store = opened.ok ? opened.value : null;
  const list = store?.list() ?? [];
  const timer = reviewedAction("timer", store, list.find((entry) => entry.id === REVIEWED_TIMER.id), request);
  const coach = reviewedAction("coach", store, list.find((entry) => entry.id === REVIEWED_COACH.id), request);
  const adapters = REVIEWED_INSTALLED_ADAPTERS.map((adapter) =>
    reviewedAction(adapter.action, store, list.find((entry) => entry.id === adapter.pin.module), request));
  const excluded = new Set([
    REVIEWED_TIMER.id,
    REVIEWED_COACH.id,
    ...REVIEWED_INSTALLED_ADAPTERS.map((adapter) => adapter.pin.module),
  ]);
  const entries = Object.freeze([
    timer,
    coach,
    ...adapters,
    ...genericModules(store, excluded, request),
  ]);
  const providerTools = adapters.map((entry) => Object.freeze({
    id: entry.id,
    label: entry.label,
    lifetime: "independent-job" as const,
    available: entry.available,
    ...(entry.available ? {} : { reason: entry.reason }),
  }));
  return Object.freeze({ entries, providerTools: Object.freeze(providerTools) });
}

export function needsTimerUpgrade(entry: CapabilityInventoryEntry | undefined): boolean {
  return entry?.id === REVIEWED_TIMER.id && entry.reason === "pin_mismatch" &&
    entry.version === PREVIOUS_TIMER.version && entry.sha256 === PREVIOUS_TIMER.sha256 &&
    entry.enabled && entry.capabilityApproved;
}

/** Short one-step reason line for local owner guidance/help. Never includes module text. */
export function capabilityReasonText(entry: CapabilityInventoryEntry): string {
  switch (entry.reason) {
    case "available":
      return `${entry.label} is available.`;
    case "not_installed":
      return `${entry.label} is not installed. Quit and run jarvis modules to review the staged package, then restart.`;
    case "pin_mismatch":
      if (needsTimerUpgrade(entry)) {
        const command = entry.handsFree ? "jarvis run --hands-free" : "jarvis run";
        return `Timer needs an update. Type quit, run ${command} and press 2 at the Timer upgrade prompt.`;
      }
      return `${entry.label} does not match the reviewed version and digest. Quit and run jarvis modules status ${entry.id} to review it.`;
    case "disabled":
      return `${entry.label} is disabled. Quit and run jarvis modules to enable the reviewed package, then restart.`;
    case "damaged":
    case "incompatible":
    case "integrity_unavailable":
      return `${entry.label} is unavailable (${entry.reason}). Quit and run jarvis modules status ${entry.id} to review it.`;
    case "capability_not_approved":
      return `${entry.label} needs its local capability approved. Quit and run jarvis modules status ${entry.id}.`;
    case "desktop_verification_required":
      return `${entry.label} requires desktop verification. Lock the desktop for 3 seconds and sign back in, or change its voice verification setting in jarvis modules.`;
    case "desktop_locked":
      return `${entry.label} is paused because the desktop is locked.`;
    case "desktop_unavailable":
      return `${entry.label} requires a verified desktop, which is unavailable here.`;
    case "provider_unavailable":
      return `${entry.label} needs a supported voice route. Run jarvis select or jarvis setup.`;
    case "no_production_route":
      return `${entry.label} is installed but has no voice route in this version.`;
    case "configuration_unreadable":
      return `${entry.label} is unavailable because the private module store could not be read.`;
  }
}

export function capabilityStatusLine(entry: CapabilityInventoryEntry): string {
  const parts = [
    `installed ${entry.installed ? entry.version ?? "yes" : "no"}`,
    `enabled ${entry.enabled ? "yes" : "no"}`,
    `reviewed pin ${entry.pinned ? "yes" : entry.installed ? "no" : "n/a"}`,
    `capability approval ${entry.capabilityApproved ? "yes" : "no"}`,
    `verification ${entry.verificationRequired ? "required" : "not required by default"}`,
    `desktop ${entry.desktopAllowed ? "allowed" : "blocked"}`,
    `run ${entry.handsFree ? "hands-free" : "terminal review"}`,
    `route ${entry.routeAvailable ? "available" : "unavailable"}`,
    ...(entry.id === REVIEWED_TIMER.id ? [`status sharing ${entry.providerStatusShared ? "on" : "off"}`] : []),
    `result ${entry.reason}`,
  ];
  return `${entry.label}: ${parts.join("; ")}.`;
}
