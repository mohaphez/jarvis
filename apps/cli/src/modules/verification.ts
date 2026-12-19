import { readPreferenceFile, writePreferenceFile } from "@jarvis/configuration/files";
import type { InstalledModule } from "@jarvis/modules";
import { REVIEWED_COACH } from "@jarvis/providers";
import { z } from "zod";

import { REVIEWED_TEXT_STATS } from "../adapters/registry.js";
import { pickMenu } from "../menu-view.js";
import type { CliPorts } from "../ports.js";
import { REVIEWED_TIMER } from "../timer/source.js";
import { confirmChange } from "./actions.js";
import { identity, say } from "./view.js";

export const VOICE_ACTIONS = {
  timer: { pin: REVIEWED_TIMER, action: REVIEWED_TIMER.tool, required: false },
  coach: { pin: REVIEWED_COACH, action: REVIEWED_COACH.skill, required: true },
  "text-stats": {
    pin: { id: REVIEWED_TEXT_STATS.pin.module, version: REVIEWED_TEXT_STATS.pin.version, sha256: REVIEWED_TEXT_STATS.pin.sha256 },
    action: REVIEWED_TEXT_STATS.pin.tool,
    required: REVIEWED_TEXT_STATS.verificationDefault,
  },
} as const;
export type VoiceAction = keyof typeof VOICE_ACTIONS;

const rule = z.strictObject({
  module: z.string().min(1).max(64), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  action: z.string().min(1).max(64).nullable(), required: z.boolean(),
});
const rules = z.array(rule).max(128);
type Rule = z.infer<typeof rule>;

async function load(profile: string): Promise<Rule[] | null> {
  const file = await readPreferenceFile(profile, "verification");
  if (!file.ok) return null;
  if (file.text === null) return [];
  try { return rules.parse(JSON.parse(file.text)); }
  catch { return null; }
}

function matches(entry: Rule, pin: { id: string; sha256: string }): boolean {
  return entry.module === pin.id && entry.sha256 === pin.sha256;
}

function required(entries: readonly Rule[], action: VoiceAction): boolean {
  const spec = VOICE_ACTIONS[action];
  const settings = entries.filter((entry) => matches(entry, spec.pin));
  return settings.find((entry) => entry.action === spec.action)?.required
    ?? settings.find((entry) => entry.action === null)?.required ?? spec.required;
}

/** Keep the old digest's rules for rollback. The 0.2 start action was renamed in 0.3. */
export async function copyTimerVerification(profile: string, oldSha: string): Promise<boolean> {
  const entries = await load(profile);
  if (entries === null) return false;
  const next = [...entries];
  for (const entry of entries) {
    if (entry.module !== REVIEWED_TIMER.id || entry.sha256 !== oldSha) continue;
    const action = entry.action === "start_timer" ? REVIEWED_TIMER.tool : entry.action;
    if (next.some((existing) => matches(existing, REVIEWED_TIMER) && existing.action === action)) continue;
    next.push({ ...entry, action, sha256: REVIEWED_TIMER.sha256 });
  }
  if (next.length === entries.length) return true;
  return rules.safeParse(next).success && (await writePreferenceFile(profile, "verification", JSON.stringify(next))).ok;
}

export async function verificationPolicy(profile: string): Promise<Readonly<Record<VoiceAction, boolean>> | null> {
  const entries = await load(profile);
  if (entries === null) return null;
  const result: Partial<Record<VoiceAction, boolean>> = {};
  for (const action of Object.keys(VOICE_ACTIONS) as VoiceAction[]) result[action] = required(entries, action);
  return Object.freeze(result as Record<VoiceAction, boolean>);
}

export async function verificationMenu(ports: CliPorts, profile: string, installed: InstalledModule): Promise<void> {
  const entries = await load(profile);
  if (entries === null) { say(ports, "Cannot read verification settings. Desktop verification remains required."); return; }
  const actions = Object.values(VOICE_ACTIONS).filter(({ pin }) => pin.id === installed.id && pin.sha256 === installed.sha256);
  if (actions.length === 0) { say(ports, "This installation has no supported hands-free actions."); return; }
  const options = [null, ...actions.map(({ action }) => action)];
  const scope = await pickMenu(ports, AbortSignal.timeout(120_000), "Hands-free desktop verification", options.map((action) => {
    const saved = entries.find((entry) => matches(entry, installed) && entry.action === action);
    const fallback = action === null ? (actions[0]?.required === false ? "default off" : "default on") : "inherit module";
    return { id: action ?? "*", label: `${action ?? "Module default"} (${saved === undefined ? fallback : saved.required ? "on" : "off"})`,
      help: "An action setting takes priority over the module default. A detected lock always stops work." };
  }));
  if (scope === undefined) return;
  const action = scope === "*" ? null : scope;
  const choice = await pickMenu(ports, AbortSignal.timeout(120_000), "Require desktop verification?", [
    { id: "on", label: "On", help: "Require a verified desktop for this voice action." },
    { id: "off", label: "Off", help: "Allow anyone nearby to request this action even when desktop checks fail." },
    { id: "reset", label: action === null ? "Restore default" : "Inherit module", help: "Remove this setting." },
  ]);
  if (choice === undefined) return;
  const next = entries.filter((entry) => !matches(entry, installed) || entry.action !== action);
  if (choice !== "reset") next.push({ module: installed.id, sha256: installed.sha256, action, required: choice === "on" });
  const pin = { module: installed.id, version: installed.version, sha256: installed.sha256 };
  if (!await confirmChange(ports, `${identity(pin)}\nHands-free desktop verification for ${action ?? "module default"}: ${choice}.\nWhen off, nearby speakers can use this action even if the desktop cannot report locks. Installation and provider permissions still apply.`)) return;
  if (!rules.safeParse(next).success || !(await writePreferenceFile(profile, "verification", JSON.stringify(next))).ok) {
    say(ports, "Verification settings could not be saved.");
    return;
  }
  say(ports, "Verification setting saved for future hands-free runs.");
}
