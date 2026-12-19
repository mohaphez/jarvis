import { CURATED_DESKTOP_APPS, curatedDesktopApp, type AllowedDesktopApp } from "@jarvis/security";
import { readPreferenceFile, writePreferenceFile } from "@jarvis/configuration/files";
import { z } from "zod";

const curatedIdSchema = z.string().refine((value) => curatedDesktopApp(value) !== undefined, { error: "unknown_app_identity" });
const appSchema = z.strictObject({ id: curatedIdSchema });

const configSchema = z.strictObject({
  version: z.literal(2),
  apps: z.array(appSchema).max(16).refine((apps) => new Set(apps.map((app) => app.id)).size === apps.length, { error: "duplicate_app" }),
});

export type DesktopConfig = z.output<typeof configSchema>;
export type DesktopAllowedAppConfig = AllowedDesktopApp & { readonly configId: string };

export type DesktopConfigResult =
  | { readonly ok: true; readonly config: DesktopConfig }
  | { readonly ok: false; readonly reason: "unreadable" | "invalid" };

export async function readDesktopConfig(profile: string): Promise<DesktopConfigResult> {
  const file = await readPreferenceFile(profile, "desktop");
  if (!file.ok) return { ok: false, reason: "unreadable" };
  if (file.text === null) return { ok: true, config: { version: 2, apps: [] } };
  try {
    const parsed = configSchema.safeParse(JSON.parse(file.text));
    return parsed.success ? { ok: true, config: parsed.data } : { ok: false, reason: "invalid" };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

export function parseDesktopApp(value: unknown): DesktopAllowedAppConfig | null {
  const parsed = appSchema.safeParse(value);
  if (!parsed.success) return null;
  const fixed = curatedDesktopApp(parsed.data.id);
  return fixed === undefined ? null : Object.freeze({ ...fixed, args: Object.freeze([...fixed.args]), configId: fixed.id });
}

export function enabledDesktopApps(config: DesktopConfig): readonly DesktopAllowedAppConfig[] {
  return Object.freeze(config.apps.flatMap((entry) => {
    const app = parseDesktopApp(entry);
    return app === null ? [] : [app];
  }));
}

export function curatedDesktopChoices(): readonly AllowedDesktopApp[] {
  return CURATED_DESKTOP_APPS;
}

export async function writeDesktopConfig(profile: string, config: DesktopConfig): Promise<boolean> {
  const parsed = configSchema.safeParse(config);
  if (!parsed.success) return false;
  return (await writePreferenceFile(profile, "desktop", JSON.stringify(parsed.data))).ok;
}
