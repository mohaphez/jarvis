import { dirname, join } from "node:path";

import { ModuleStore } from "@jarvis/modules";

import type { CliPorts } from "../ports.js";
import { locateProfile, type ProfileLocation, readProfile, whileOwned } from "../profile-access.js";
import { moduleFailure, say } from "./view.js";

/** Caller must validate this profile and hold its ownership lock throughout store use. */
export function moduleStorePath(location: ProfileLocation): string {
  return join(dirname(location.file), "modules");
}

export async function withModuleStore(ports: CliPorts, use: (store: ModuleStore, profile: string) => number | Promise<number>): Promise<number> {
  const location = await locateProfile(ports.environment);
  if (!location.ok) { say(ports, location.message); return 1; }
  const result = await whileOwned(location, async () => {
    const profile = await readProfile(location.file);
    if (!profile.ok) { say(ports, profile.message); return 1; }
    const opened = await ModuleStore.open(moduleStorePath(location));
    return opened.ok ? use(opened.value, location.file) : moduleFailure(ports, opened.error.code);
  });
  if (typeof result === "number") return result;
  say(ports, result.message);
  return 1;
}
