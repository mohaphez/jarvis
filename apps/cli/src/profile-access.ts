import type { Profile } from "@jarvis/configuration";
import { inputPreferencesPath, loadProfile, permissionsPath, profilePath, saveProfile } from "@jarvis/configuration/files";
import { acquireProfileOwnership, privateRuntimeDirectory, type ProfileOwnership } from "@jarvis/security";

import { PATH_ERROR_TEXT, PROFILE_ERROR_TEXT } from "./copy.js";

/** A refusal already worded for the person. Never carries file contents or values. */
export interface Refused {
  readonly ok: false;
  readonly message: string;
}

export interface ProfileLocation {
  readonly ok: true;
  /** The profile file, as `profilePath()` spells it: the identity ownership is bound to. */
  readonly file: string;
  /** Separate saved permissions, under the same ownership lock. */
  readonly permissions: string;
  /** Separate per-input levels and automation opt-in. */
  readonly inputPreferences: string;
  /** The private runtime directory for the ownership lock and control socket. */
  readonly runtime: string;
}

/** Where this user's profile and runtime directory are. */
export async function locateProfile(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<ProfileLocation | Refused> {
  const file = profilePath(environment);
  const permissions = permissionsPath(environment);
  const inputPreferences = inputPreferencesPath(environment);
  if (file === null || permissions === null || inputPreferences === null) {
    return refused(PROFILE_ERROR_TEXT.relative_path);
  }
  const runtime = await privateRuntimeDirectory(environment);
  if (!runtime.ok) {
    return refused(PATH_ERROR_TEXT[runtime.error.code]);
  }
  return { ok: true, file, permissions, inputPreferences, runtime: runtime.path };
}

export async function readProfile(file: string): Promise<{ readonly ok: true; readonly profile: Profile } | Refused> {
  const loaded = await loadProfile(file);
  return loaded.ok ? { ok: true, profile: loaded.profile } : refused(PROFILE_ERROR_TEXT[loaded.error.code]);
}

export async function writeProfile(file: string, profile: Profile): Promise<{ readonly ok: true } | Refused> {
  const saved = await saveProfile(file, profile);
  return saved.ok ? saved : refused(PROFILE_ERROR_TEXT[saved.error.code]);
}

/**
 * Run `change` while holding the profile's ownership lock, the same lock `jarvis run` holds
 * for its whole life. A profile or key can therefore never change under a running Jarvis:
 * the change is refused until it shuts down.
 */
export async function whileOwned<T>(location: ProfileLocation, change: (ownership: ProfileOwnership) => Promise<T>): Promise<T | Refused> {
  const owned = await acquireProfileOwnership(location.runtime, location.file);
  if (!owned.ok) {
    return refused(PATH_ERROR_TEXT[owned.error.code]);
  }
  try {
    return await change(owned.ownership);
  } finally {
    await owned.ownership.release();
  }
}

export function refused(message: string): Refused {
  return { ok: false, message };
}
