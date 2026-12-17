import { destinationOf } from "@jarvis/configuration";
import { loadProfile, type LoadProfileResult, profilePath } from "@jarvis/configuration/files";
import { voiceCapabilitiesFor } from "@jarvis/providers";

import { MENU_COPY as copy } from "./menu-copy.js";
import { menuLine } from "./menu-view.js";
import type { CliPorts } from "./ports.js";
import { routeId } from "./render.js";

export async function inspectMenuProfile(ports: CliPorts): Promise<LoadProfileResult> {
  const file = profilePath(ports.environment);
  return file === null ? { ok: false, error: { code: "relative_path" } } : loadProfile(file);
}

/** Read-only observation. In particular, do not locate/create a runtime or acquire a lock. */
export async function doctor(ports: CliPorts): Promise<number> {
  const say = (message: string): void => { menuLine(ports, message); };
  say(copy.doctor);
  say(copy.doctorHelp);
  const loaded = await inspectMenuProfile(ports);
  if (!loaded.ok) {
    say(`${copy.profileRefused} [${loaded.error.code}]`);
    say(copy.unchecked);
    return 1;
  }
  say(copy[loaded.source === "absent" ? "profileMissing" : "profileObserved"]);
  const destination = destinationOf(loaded.profile, "voice");
  if (destination !== null) {
    say(`${copy.saved}: ${routeId(destination)}`);
    say(copy[voiceCapabilitiesFor(destination) === undefined ? "unsupported" : "supported"]);
  }
  say(`${copy.diagnostics}: ${copy[loaded.profile.diagnostics.enabled ? "on" : "off"]}`);
  say(`${copy.sessionMax}: ${String(loaded.profile.session.maxSessionSeconds)}`);
  say(`${copy.idleMax}: ${String(loaded.profile.session.idleSeconds)}`);
  say(copy.idleDefault);
  say(copy.starts);
  say(copy.unchecked);
  say(copy.remedy);
  return 0;
}
